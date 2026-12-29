import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { POSITIONS } from './dictionary';
import { examplePages } from './example';
import { addDays } from './read';
import { outcomesOf, totalsOf } from './report';
import type { VisitsDatabase, VisitsStatement } from './store';
import { viewOf } from './view';

const NOW = Date.parse('2026-12-29T18:00:00Z');
const TODAY = '2026-12-29';
const TABLES = ['counters', 'receipts', 'days', 'months', 'deploys'];

let proxy: Awaited<ReturnType<typeof getPlatformProxy>>;
let db: VisitsDatabase;
const run = (...statements: string[]) => db.batch(statements.map((sql) => db.prepare(sql)));

beforeAll(async () => {
	proxy = await getPlatformProxy({ configPath: join(import.meta.dirname, '../../wrangler.jsonc'), persist: false });
	db = (proxy.env as { VISITS: VisitsDatabase }).VISITS;
	const sql = readFileSync(join(import.meta.dirname, '../../migrations/visits/0001_counters.sql'), 'utf8').replace(/^--.*$/gm, '');
	await run(...sql.split(';').filter((statement) => statement.trim()));
}, 60_000);
afterAll(() => proxy?.dispose());
beforeEach(() => run(...TABLES.map((table) => `DELETE FROM ${table}`)));

const open = (day: string, pages: number, gap: string | null = null) => run(
	`INSERT INTO days (day, gap) VALUES ('${day}', ${gap ? `'${gap}'` : 'NULL'})`,
	`INSERT INTO counters VALUES ('${day}', 1, 0, 'phone', ${pages}), ('${day}', 1, 0, 'chrome', ${pages}), ('${day}', 1, ${POSITIONS.turn}, '', ${pages})`,
);
const daysOf = async (period: string | null) => {
	const view = await viewOf(db, period, NOW);
	if (view.kind !== 'days') throw new Error(view.kind);
	return view;
};
const opened = (view: { cells: Parameters<typeof totalsOf>[0] }) => outcomesOf(totalsOf(view.cells)).opened;

/** Counts the rows D1 says it read. */
function metered() {
	const meter = { rows: 0 };
	const counting: VisitsDatabase = {
		prepare: (sql) => db.prepare(sql),
		batch: async <T>(statements: VisitsStatement[]) => {
			const results = await db.batch<T>(statements);
			meter.rows += results.reduce((sum, { meta }) => sum + (meta as unknown as { rows_read: number }).rows_read, 0);
			return results;
		},
	};
	return { meter, counting };
}

describe('viewOf', () => {
	it('takes whole days, today apart, and compares with the days just before', async () => {
		await open(TODAY, 100);
		await open('2026-12-28', 1);
		await open('2026-12-15', 2);
		await open('2026-12-14', 4);
		await open('2026-12-01', 8);
		await open('2026-11-30', 16);
		const view = await daysOf('14');
		expect(view.days.map(({ day }) => day)).toEqual(Array.from({ length: 14 }, (_, i) => addDays('2026-12-15', i)));
		expect(opened(view)).toBe(3);
		expect(view.parts[2].leads[0].before?.of).toBe(12);
		expect(totalsOf(view.today.cells)('opened')).toBe(100);
		expect(view.name).toBe('15 Dec to 28 Dec');
	});

	it('leaves incomplete and unmeasured days out, and names them', async () => {
		await open('2026-12-28', 1);
		await open('2026-12-27', 50, 'full');
		await run(`INSERT INTO counters VALUES ('2026-12-26', 1, 0, 'phone', 70)`);
		const view = await daysOf('14');
		expect(opened(view)).toBe(1);
		expect(view.complete).toBe(1);
		expect(view.leftOut).toEqual([{ first: '2026-12-15', last: '2026-12-26', why: 'not measured' }, { first: '2026-12-27', last: '2026-12-27', why: 'daily budget spent' }]);
		expect(view.before).toBeNull();
		expect(view.parts[2].leads[0].before).toBeNull();
	});

	it('compares nothing with 90 days, and falls back to 30', async () => {
		await open('2026-09-30', 5);
		const view = await daysOf('90');
		expect(view.days).toHaveLength(90);
		expect(opened(view)).toBe(5);
		expect(view.before).toBeNull();
		for (const period of [null, '7', "14' OR 1"]) expect((await daysOf(period)).days).toHaveLength(30);
	});

	it('shows the deploys on their day', async () => {
		await run(`INSERT INTO deploys VALUES ('2026-12-20', 'abc1234'), ('2026-12-20', 'def5678')`);
		expect((await daysOf('14')).days.find(({ day }) => day === '2026-12-20')?.deploys).toEqual(['abc1234', 'def5678']);
	});

	it('reads the months, and one month against the one before', async () => {
		await run(
			`INSERT INTO months VALUES ('2026-08', 1, 0, 40), ('2026-09', 1, 0, 60), ('2026-09', 1, 1, 50)`,
			`INSERT INTO days (day, gap) VALUES ('2026-08-30', NULL), ('2026-09-01', NULL), ('2026-09-02', NULL), ('2026-09-03', 'full'), ('2026-12-01', NULL)`,
		);
		const list = await viewOf(db, 'months', NOW);
		expect(list.kind === 'month' && list.month).toBe('2026-09');
		expect(list.kind === 'month' && list.months.map(({ month, completeDays }) => [month, completeDays])).toEqual([['2026-09', 2], ['2026-08', 1]]);
		const month = await viewOf(db, '2026-09', NOW);
		if (month.kind !== 'month') throw new Error(month.kind);
		expect(month.parts[2].leads[0]).toMatchObject({ now: { n: 50, of: 60 }, before: { n: 0, of: 40 } });
		expect(await viewOf(db, '2020-01', NOW)).toMatchObject({ kind: 'month', month: '2026-09' });
	});

	it('reads an empty database', async () => {
		for (const period of ['14', '30', '90']) expect(opened(await daysOf(period))).toBe(0);
		expect(await viewOf(db, 'months', NOW)).toEqual({ kind: 'none' });
	});

	it('reads about 10,000 rows at most for 90 days of 20 pages, and for 30 days of 700', async () => {
		const read = async (period: string, pages: number) => {
			await run(...TABLES.map((table) => `DELETE FROM ${table}`));
			for (let age = 0; age <= 90; age++) {
				const day = addDays(TODAY, -age);
				await db.batch([
					db.prepare(`INSERT INTO days (day) VALUES (?1)`).bind(day),
					db.prepare(`INSERT INTO counters SELECT ?1, 1, value ->> 0, value ->> 1, value ->> 2 FROM json_each(?2)`).bind(day, JSON.stringify(examplePages(age + 1, pages))),
				]);
			}
			const { meter, counting } = metered();
			await viewOf(counting, period, NOW);
			return meter.rows;
		};
		expect(await read('90', 20)).toBeLessThan(10_000);
		expect(await read('30', 700)).toBeLessThan(10_500);
	}, 60_000);
});
