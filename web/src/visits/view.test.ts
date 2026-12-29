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
	it('defaults to today, with no comparison or record, and picks up new counters', async () => {
		await open('2026-12-28', 10);
		expect(opened(await daysOf(null))).toBe(0);
		await open(TODAY, 1, 'started');
		for (const period of [null, 'today', '7', "14' OR 1"]) {
			const view = await daysOf(period);
			expect(view).toMatchObject({ live: true, complete: 0, perDay: null, cellsBefore: null, record: null });
			expect(view.days).toHaveLength(1);
			expect(opened(view)).toBe(1);
		}
	});

	it('includes today in shares and compares only complete days for volume', async () => {
		await open(TODAY, 100);
		await open('2026-12-28', 1);
		await open('2026-12-16', 2);
		await open('2026-12-15', 4);
		await open('2026-12-02', 8, 'started');
		await open('2026-12-01', 16);
		const view = await daysOf('14');
		expect(view.days.map(({ day }) => day)).toEqual(Array.from({ length: 14 }, (_, i) => addDays('2026-12-16', i)));
		expect(opened(view)).toBe(103);
		expect(view.parts[2].leads[0].before?.of).toBe(12);
		expect(view).toMatchObject({ name: '16 Dec to 29 Dec', complete: 2, perDay: 1.5, perDayBefore: 4 });
		expect(view.record).toContain('Opened: 3 (');
	});

	it('names gaps and counts partial days except tests', async () => {
		await open(TODAY, 5, 'tests');
		await open('2026-12-28', 1, 'started');
		await open('2026-12-27', 50, 'full');
		await run(`INSERT INTO counters VALUES ('2026-12-26', 1, 0, 'phone', 70)`);
		expect(opened(await daysOf('today'))).toBe(0);
		const view = await daysOf('14');
		expect(opened(view)).toBe(51);
		expect(view).toMatchObject({ complete: 0, record: null, perDay: null, before: null });
		expect(view.gaps.map(({ why }) => why)).toEqual(['not measured', 'daily budget spent', 'collection started', 'tests']);
		expect(view.parts[2].leads[0].before).toBeNull();
	});

	it('compares nothing with 90 days', async () => {
		await open('2026-10-01', 5);
		const view = await daysOf('90');
		expect(view.days).toHaveLength(90);
		expect(opened(view)).toBe(5);
		expect(view.before).toBeNull();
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

	it('keeps Today under 1,000 D1 rows and history around 10,000', async () => {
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
		const { meter, counting } = metered();
		await viewOf(counting, 'today', NOW);
		expect(meter.rows).toBeGreaterThan(0);
		expect(meter.rows).toBeLessThan(1_000);
	}, 60_000);
});
