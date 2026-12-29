/** Reads what the private page shows: under 10,000 rows of D1 for 90 days of 20 pages (ADR 0045). */
import { VERSION } from './dictionary';
import { utcDay } from './message';
import { DAYS_KEPT, type VisitsDatabase } from './store';

/** Pages of one counter: position, slice, pages. */
export type Cell = [position: number, slice: string, pages: number];

export interface Day {
	day: string;
	/** False when the collection was closed: not the same as a day without a page. */
	measured: boolean;
	/** Why the day is incomplete. */
	gap: string | null;
	cells: Cell[];
	deploys: string[];
}

export interface Month {
	month: string;
	completeDays: number;
	cells: Cell[];
}

const DAY_MS = 86_400_000;
export const addDays = (day: string, count: number) => utcDay(Date.parse(day) + count * DAY_MS);

/** Every day from `first` to `last`, whether measured or not. */
export async function readDays(db: VisitsDatabase, first: string, last: string): Promise<Day[]> {
	const [counters, days, deploys] = await db.batch<Record<string, string>>([
		db.prepare(`SELECT day, json_group_array(json_array(position, slice, pages)) AS cells FROM counters
WHERE day BETWEEN ?1 AND ?2 AND version = ${VERSION} GROUP BY day`).bind(first, last),
		db.prepare('SELECT day, gap FROM days WHERE day BETWEEN ?1 AND ?2').bind(first, last),
		db.prepare('SELECT day, build FROM deploys WHERE day BETWEEN ?1 AND ?2').bind(first, last),
	]);
	const cells = new Map(counters.results.map((row) => [row.day, JSON.parse(row.cells) as Cell[]]));
	const states = new Map(days.results.map((row) => [row.day, row.gap as string | null]));
	const list: Day[] = [];
	for (let day = first; day <= last; day = addDays(day, 1)) {
		list.push({
			day,
			measured: states.has(day),
			gap: states.get(day) ?? null,
			cells: cells.get(day) ?? [],
			deploys: deploys.results.filter((row) => row.day === day).map((row) => row.build),
		});
	}
	return list;
}

/** The monthly totals, latest first. A recent month only holds its days older than 90 days. */
export async function readMonths(db: VisitsDatabase, today: string): Promise<Month[]> {
	const [counters, days] = await db.batch<Record<string, unknown>>([
		db.prepare(`SELECT month, json_group_array(json_array(position, '', pages)) AS cells FROM months WHERE version = ${VERSION} GROUP BY month`),
		db.prepare('SELECT substr(day, 1, 7) AS month, count(*) AS complete FROM days WHERE gap IS NULL AND day < ?1 GROUP BY 1').bind(addDays(today, -DAYS_KEPT)),
	]);
	const cells = new Map(counters.results.map((row) => [row.month as string, JSON.parse(row.cells as string) as Cell[]]));
	return days.results
		.map((row) => ({ month: row.month as string, completeDays: row.complete as number, cells: cells.get(row.month as string) ?? [] }))
		.sort((a, b) => b.month.localeCompare(a.month));
}
